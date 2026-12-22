import sql from 'mssql';
import type { FastifyRequest } from 'fastify';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveHealthOwner } from '../owner.js';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { authorizeIntake, canonicalJson, date, favoriteSearchKey, instant, mealCopy, normalizeSearchText, preparePlan, suggest, text, writeDefinition, writeMeal, type BudgetContext, type FavoriteAuthority, type FavoriteInput, type IntakeAuthority, type MealInput, type PlanRequest, type Suggestion } from './model.js';
import { healthQuerySources, type HealthSourceId } from '@jarvis/contracts';
import { createHealthChanges, type HealthChangeSink } from '../revisions.js';
import { favoriteFingerprint } from '../records.js';

const fields = {
  id: ['id', sql.NVarChar(256)], idempotencyKey: ['idempotency_key', sql.NVarChar(256)],
  mealName: ['meal_name', sql.NVarChar(sql.MAX)], mealType: ['meal_type', sql.NVarChar(256)],
  occurredAt: ['occurred_at', sql.NVarChar(64)], mealDate: ['meal_date', sql.Date], expiresAt: ['expires_at', sql.NVarChar(64)],
  energyKcal: ['energy_kcal', sql.Float], proteinGrams: ['protein_grams', sql.Float], carbohydratesGrams: ['carbohydrates_grams', sql.Float],
  fatGrams: ['fat_grams', sql.Float], fiberGrams: ['fiber_grams', sql.Float], confidence: ['confidence', sql.NVarChar(256)],
  captureMethod: ['capture_method', sql.NVarChar(256)], components: ['components_json', sql.NVarChar(sql.MAX)], provenance: ['nutrient_provenance_json', sql.NVarChar(sql.MAX)],
} as const;
const select = Object.values(fields).map(([column]) => `[${column}]`).join(', ') + ', source, revision, deleted_at, created_at, updated_at';
const equalKey = (column: string, param: string) => `[${column}]=@${param} AND DATALENGTH([${column}])=DATALENGTH(@${param})`;
// Metadata only: never queue a correction or erase native-write uncertainty.
const invalidateExport = "apple_health_status=CASE apple_health_status WHEN N'written' THEN N'out_of_sync' WHEN N'claimed' THEN N'uncertain' WHEN N'pending' THEN N'cancelled' ELSE apple_health_status END";
function favoriteNames(row: Record<string, unknown>): string[] {
  const aliases: unknown = JSON.parse(row.aliases_json as string);
  if (!Array.isArray(aliases) || aliases.length > 30 || aliases.some((alias) => typeof alias !== 'string')) throw new ToolFailure('Stored favourite aliases are invalid.');
  return [row.normalized_name as string, row.favorite_name as string, ...aliases as string[]].map(normalizeSearchText);
}
function bind(request: sql.Request, input: MealInput): sql.Request {
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const [, type] = fields[key];
    const value = key === 'components' || key === 'provenance' ? canonicalJson(input[key]) : key === 'mealDate' ? new Date(`${input.mealDate}T00:00:00Z`) : input[key];
    request.input(key, type, value);
  }
  return request;
}
function same(row: Record<string, unknown>, input: MealInput): boolean {
  return Object.entries(fields).every(([key, [column]]) => {
    const value = input[key as keyof MealInput];
    if (key === 'mealDate') return row[column] instanceof Date && (row[column] as Date).toISOString().slice(0, 10) === value;
    if (key === 'components' || key === 'provenance') return canonicalJson(JSON.parse(row[column] as string)) === canonicalJson(value);
    return row[column] === value;
  });
}
export interface HistoryPage { rows: Record<string, unknown>[]; next: { createdAt: string; id: string } | null }
export interface DaysPage { rows: Record<string, unknown>[]; next: { date: string } | null }
export interface EstimateResolutionEvidence {
  /** Snapshot read before interpretation. Only the occurrence and meal slot may change. */
  expectedMeal: MealInput;
  scheduledMeal: MealInput;
  /** Present only for an offer recovered from actual Jarvis text. */
  conversationOffer?: { text: string; at: Date };
  /** Unanswered draft observed when the owner chose a newer offer from the conversation. */
  supersededDraftId?: string;
}

/** No production registration. Construct only after existing Jarvis authentication. */
export class NutritionStore {
  private readonly changes = createHealthChanges();
  private constructor(private readonly pool: sql.ConnectionPool, private readonly owner: string, private readonly now: () => string,
    changes?: HealthChangeSink) {
    // Notification failure must not fail an acknowledged mutation or replay SQL.
    if (changes) this.changes.subscribe(change => changes.publish(change));
  }
  static forRequest(pool: sql.ConnectionPool, request: FastifyRequest, now = () => new Date().toISOString(), changes?: HealthChangeSink): NutritionStore {
    return new NutritionStore(pool, resolveHealthOwner(request), now, changes);
  }
  static forOwner(pool: sql.ConnectionPool, owner: string): NutritionStore {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(owner)) throw new TypeError('Invalid Health owner');
    return new NutritionStore(pool, owner.toLowerCase(), () => new Date().toISOString());
  }
  private request(parent: sql.Transaction | sql.ConnectionPool, signal: AbortSignal): sql.Request {
    signal.throwIfAborted();
    return (parent instanceof sql.Transaction ? new sql.Request(parent) : new sql.Request(parent)).input('owner', sql.UniqueIdentifier, this.owner);
  }
  private async query(request: sql.Request, query: string, signal: AbortSignal) {
    const cancel = () => request.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try { signal.throwIfAborted(); return await request.query<Record<string, unknown>>(query); }
    finally { signal.removeEventListener('abort', cancel); }
  }
  private async read(request: sql.Request, query: string, signal: AbortSignal) {
    try { return await this.query(request, query, signal); }
    catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Nutrition read failed. No record content or provider diagnostics are exposed.');
    }
  }
  private async transaction<T>(signal: AbortSignal, action: (transaction: sql.Transaction, changed: () => void) => Promise<T>,
    source: HealthSourceId = healthQuerySources.meals): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const transaction = new sql.Transaction(this.pool);
      let changed = false;
      let result: T;
      try {
        await transaction.begin();
        result = await action(transaction, () => { changed = true; });
        signal.throwIfAborted();
        await transaction.commit();
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        if (signal.aborted) throw signal.reason;
        if ((error as { number?: number }).number === 1205 && attempt < 2) { await delay(20 * (attempt + 1), undefined, { signal }); continue; }
        if (error instanceof ToolRefusal) throw error;
        if ([2601, 2627, 51001].includes((error as { number?: number }).number ?? 0)) throw new ToolRefusal('This nutrition key conflicts with an existing exact key.');
        throw new ToolFailure('Nutrition persistence failed. Retry with the same operation key; no successful write is claimed.');
      }
      if (changed) this.changes.publish({ owner: this.owner, sources: [source] });
      return result;
    }
  }
  /** Keep the exact estimate shown in chat across tool calls, restarts and replicas. */
  async stageEstimate(sessionId: string, messageId: string, meal: MealInput, signal: AbortSignal): Promise<MealInput> {
    return this.transaction(signal, async transaction => {
      const req = this.request(transaction, signal).input('session', sql.BigInt, BigInt(sessionId))
        .input('message', sql.BigInt, BigInt(messageId)).input('meal', sql.NVarChar(sql.MAX), canonicalJson(meal));
      const result = await this.query(req, `
        IF NOT EXISTS (SELECT 1 FROM daily.nutrition_estimate_drafts WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND session_id=@session)
          INSERT INTO daily.nutrition_estimate_drafts(owner_object_id,session_id,source_message_id,meal_json) VALUES (@owner,@session,@message,@meal);
        ELSE
          UPDATE daily.nutrition_estimate_drafts SET source_message_id=@message, meal_json=@meal,
            proposed_at=SYSUTCDATETIME(), decision=NULL, decision_message_id=NULL
            WHERE owner_object_id=@owner AND session_id=@session AND source_message_id<@message
              AND (decision_message_id IS NULL OR decision_message_id<@message
                OR (decision_message_id=@message AND decision='decline'));
        SELECT meal_json FROM daily.nutrition_estimate_drafts WHERE owner_object_id=@owner AND session_id=@session AND source_message_id=@message AND decision IS NULL;`, signal);
      const saved = result.recordset[0]?.meal_json;
      if (typeof saved !== 'string') throw new ToolRefusal('A newer food estimate is pending.');
      return JSON.parse(saved) as MealInput;
    });
  }

  async pendingEstimate(sessionId: string, replyId: string, signal: AbortSignal, includeDeclinedForRevision = false) {
    const req = this.request(this.pool, signal).input('session', sql.BigInt, BigInt(sessionId))
      .input('reply', sql.BigInt, BigInt(replyId)).input('includeDeclined', sql.Bit, includeDeclinedForRevision);
    const result = await this.read(req, `SELECT source_message_id, proposed_at, meal_json, decision FROM daily.nutrition_estimate_drafts
      WHERE owner_object_id=@owner AND session_id=@session AND (decision IS NULL OR decision_message_id=@reply
        OR (@includeDeclined=1 AND decision='decline' AND decision_message_id<@reply))`, signal);
    const row = result.recordset[0];
    return row ? { messageId: String(row.source_message_id), proposedAt: row.proposed_at as Date,
      decision: row.decision as 'approve' | 'decline' | null, meal: JSON.parse(String(row.meal_json)) as MealInput } : null;
  }

  /** `otherDates` also logs the approved meal on those days, in the same transaction as the estimate itself. */
  async resolveEstimate(sessionId: string, messageId: string, replyId: string, decision: 'approve' | 'decline', signal: AbortSignal,
    evidence?: EstimateResolutionEvidence, otherDates: readonly string[] = []) {
    const updated = evidence ? { ...evidence.expectedMeal, mealType: evidence.scheduledMeal.mealType,
      mealDate: evidence.scheduledMeal.mealDate, occurredAt: evidence.scheduledMeal.occurredAt } : null;
    if (updated) writeMeal(updated, this.now());
    return this.transaction(signal, async (transaction, changed) => {
      const req = this.request(transaction, signal).input('session', sql.BigInt, BigInt(sessionId))
        .input('proposal', sql.BigInt, BigInt(messageId)).input('reply', sql.BigInt, BigInt(replyId))
        .input('decision', sql.VarChar(7), decision)
        .input('expected', sql.NVarChar(sql.MAX), evidence ? canonicalJson(evidence.expectedMeal) : null)
        .input('updated', sql.NVarChar(sql.MAX), updated ? canonicalJson(updated) : null)
        .input('offer', sql.NVarChar(sql.MAX), evidence?.conversationOffer?.text ?? null)
        .input('supersededDraft', sql.BigInt, evidence?.supersededDraftId ? BigInt(evidence.supersededDraftId) : null);
      const result = await this.query(req, `
        IF @offer IS NOT NULL
        BEGIN
          DECLARE @offeredAt datetime2(7) = (
            SELECT at FROM dbo.messages WITH (HOLDLOCK) WHERE id=@proposal AND jarvis_session_id=@session
              AND role=N'jarvis' AND text COLLATE Latin1_General_100_BIN2=@offer AND DATALENGTH(text)=DATALENGTH(@offer));
          IF @offeredAt IS NOT NULL
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM daily.nutrition_estimate_drafts WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND session_id=@session)
              INSERT INTO daily.nutrition_estimate_drafts(owner_object_id,session_id,source_message_id,proposed_at,meal_json)
                VALUES (@owner,@session,@proposal,@offeredAt,@expected);
            ELSE
              UPDATE daily.nutrition_estimate_drafts SET source_message_id=@proposal, proposed_at=@offeredAt,
                meal_json=@expected, decision=NULL, decision_message_id=NULL
                WHERE owner_object_id=@owner AND session_id=@session AND source_message_id<@proposal
                  AND (decision_message_id<@proposal OR (decision IS NULL AND source_message_id=@supersededDraft));
          END;
        END;
        UPDATE draft WITH (UPDLOCK,HOLDLOCK)
        SET decision=@decision, decision_message_id=@reply,
          meal_json=CASE WHEN draft.decision IS NULL AND @updated IS NOT NULL THEN @updated ELSE draft.meal_json END
        OUTPUT INSERTED.meal_json
        FROM daily.nutrition_estimate_drafts AS draft
        WHERE draft.owner_object_id=@owner AND draft.session_id=@session AND draft.source_message_id=@proposal
          AND @reply>@proposal AND (
            (draft.decision=@decision AND draft.decision_message_id=@reply) OR
            (draft.decision IS NULL AND (@expected IS NULL OR draft.meal_json COLLATE Latin1_General_100_BIN2=@expected) AND EXISTS (
              SELECT 1 FROM dbo.messages AS m JOIN dbo.jarvis_sessions AS s ON s.id=m.jarvis_session_id
              WHERE s.id=@session AND s.ended_at IS NULL AND s.channel IN (N'chat',N'voice') AND
                m.id=@reply AND m.role=N'dan' AND CONVERT(datetime2(3),m.at)>=draft.proposed_at
            ) AND NOT EXISTS (
              SELECT 1 FROM dbo.messages WITH (HOLDLOCK) WHERE jarvis_session_id=@session AND role=N'dan' AND id>@reply
            ))
          );`, signal);
      const saved = result.recordset[0]?.meal_json;
      if (typeof saved !== 'string') throw new ToolRefusal('The food estimate or owner reply has changed. Nothing new was saved.');
      if (decision === 'decline') return null;
      const meal = JSON.parse(saved) as MealInput;
      writeMeal(meal, this.now());
      const row = await this.logMeal(transaction, changed, meal, undefined, signal);
      for (const day of otherDates.filter(day => day !== meal.mealDate)) {
        const copy = mealCopy(meal, day);
        writeMeal(copy, this.now());
        await this.logMeal(transaction, changed, copy, undefined, signal);
      }
      return row;
    });
  }

  async log(input: MealInput, authority: IntakeAuthority, signal: AbortSignal): Promise<Record<string, unknown>> {
    writeMeal(input, this.now()); input = structuredClone(input); authorizeIntake(input, authority);
    const favoriteReview = authority.favorite ? { ...authority.favorite } : undefined;
    if (favoriteReview) {
      text(favoriteReview.id);
      if (!/^[a-f0-9]{64}$/u.test(favoriteReview.fingerprint)) throw new TypeError('Invalid favourite snapshot');
    }
    return this.transaction(signal, (transaction, changed) => this.logMeal(transaction, changed, input, favoriteReview, signal));
  }

  private async logMeal(transaction: sql.Transaction, changed: () => void, input: MealInput,
    favoriteReview: IntakeAuthority['favorite'], signal: AbortSignal): Promise<Record<string, unknown>> {
    const lookup = this.request(transaction, signal).input('key', sql.NVarChar(256), input.idempotencyKey);
    const existing = (await this.query(lookup, `SELECT ${select} FROM daily.nutrition_meals WITH (UPDLOCK,HOLDLOCK)
      WHERE owner_object_id=@owner AND idempotency_key=@key;`, signal)).recordset[0];
    if (existing) {
      if (!same(existing, input) || existing.deleted_at !== null) throw new ToolRefusal('This operation key already belongs to a different or corrected intake.');
      return existing;
    }
    if (favoriteReview) {
      const favorite = (await this.query(this.request(transaction, signal).input('favoriteId', sql.NVarChar(256), favoriteReview.id),
        `SELECT * FROM daily.nutrition_favorites WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('id', 'favoriteId')};`, signal)).recordset[0];
      if (!favorite || favoriteFingerprint(favorite) !== favoriteReview.fingerprint) throw new ToolRefusal('The selected favourite changed before intake logging. Read it again; no new intake was committed.');
    }
    const now = this.now(); instant(now);
    const request = bind(this.request(transaction, signal), input).input('now', sql.NVarChar(64), now);
    changed();
    return (await this.query(request, `INSERT daily.nutrition_meals(owner_object_id,${Object.values(fields).map(([c]) => `[${c}]`).join(',')},source,created_at,updated_at)
      OUTPUT ${select.split(', ').map((c) => `INSERTED.${c}`).join(', ')}
      VALUES(@owner,${Object.keys(fields).map((key) => `@${key}`).join(',')},N'jarvis',@now,@now);`, signal)).recordset[0]!;
  }
  async correct(input: MealInput, expectedRevision: bigint, signal: AbortSignal): Promise<Record<string, unknown>> {
    writeMeal(input, this.now()); input = structuredClone(input); if (typeof expectedRevision !== 'bigint' || expectedRevision < 1n || expectedRevision >= 9223372036854775807n) throw new TypeError('Invalid meal revision');
    return this.transaction(signal, async (transaction, changed) => {
      const lookup = this.request(transaction, signal).input('key', sql.NVarChar(256), input.idempotencyKey);
      const row = (await this.query(lookup, `SELECT ${select} FROM daily.nutrition_meals WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('idempotency_key', 'key')};`, signal)).recordset[0];
      if (!row || row.deleted_at !== null || row.id !== input.id) throw new ToolRefusal('Intake not found or unavailable for correction.');
      if (BigInt(row.revision as string) === expectedRevision + 1n && same(row, input)) return row;
      if (BigInt(row.revision as string) !== expectedRevision) throw new ToolRefusal('Intake changed. Read the latest revision before correcting it.');
      const now = this.now(); instant(now);
      const request = bind(this.request(transaction, signal), input).input('now', sql.NVarChar(64), now);
      const assignments = Object.entries(fields).filter(([key]) => key !== 'id' && key !== 'idempotencyKey').map(([key, [column]]) => `[${column}]=@${key}`);
      changed();
      return (await this.query(request, `UPDATE daily.nutrition_meals SET ${assignments.join(',')},revision=revision+1,updated_at=@now,${invalidateExport}
        OUTPUT ${select.split(', ').map((c) => `INSERTED.${c}`).join(', ')} WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`, signal)).recordset[0]!;
    });
  }
  async remove(idempotencyKey: string, expectedRevision: bigint, signal: AbortSignal): Promise<Record<string, unknown>> {
    text(idempotencyKey); if (typeof expectedRevision !== 'bigint' || expectedRevision < 1n || expectedRevision >= 9223372036854775807n) throw new TypeError('Invalid meal revision');
    return this.transaction(signal, async (transaction, changed) => {
      const lookup = this.request(transaction, signal).input('key', sql.NVarChar(256), idempotencyKey);
      const row = (await this.query(lookup, `SELECT ${select} FROM daily.nutrition_meals WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('idempotency_key', 'key')};`, signal)).recordset[0];
      if (!row) throw new ToolRefusal('Intake not found.');
      if (row.deleted_at !== null && BigInt(row.revision as string) === expectedRevision + 1n) return row;
      if (row.deleted_at !== null || BigInt(row.revision as string) !== expectedRevision) throw new ToolRefusal('Intake changed. Read the latest revision before deleting it.');
      const now = this.now(); instant(now);
      changed();
      return (await this.query(this.request(transaction, signal).input('key', sql.NVarChar(256), idempotencyKey).input('now', sql.NVarChar(64), now),
        `UPDATE daily.nutrition_meals SET deleted_at=@now,updated_at=@now,revision=revision+1,${invalidateExport} OUTPUT ${select.split(', ').map((c) => `INSERTED.${c}`).join(', ')} WHERE owner_object_id=@owner AND ${equalKey('idempotency_key', 'key')};`, signal)).recordset[0]!;
    });
  }
  /** Stable keyset pages over all dates, including tombstones. No seven-day restriction. */
  async intake(idempotencyKey: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    text(idempotencyKey);
    return (await this.read(this.request(this.pool, signal).input('key', sql.NVarChar(256), idempotencyKey),
      `SELECT ${select} FROM daily.nutrition_meals WHERE owner_object_id=@owner AND ${equalKey('idempotency_key','key')};`, signal)).recordset[0] ?? null;
  }
  async history(input: { limit: number; from?: string; to?: string; after?: { createdAt: string; id: string } }, signal: AbortSignal): Promise<HistoryPage> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100 || Object.keys(input).some((key) => !['limit', 'from', 'to', 'after'].includes(key))) throw new TypeError('Invalid history page');
    if (input.from) date(input.from); if (input.to) date(input.to);
    if (input.from && input.to && input.from > input.to) throw new TypeError('Invalid history range');
    if (input.after) { instant(input.after.createdAt); text(input.after.id); }
    const request = this.request(this.pool, signal).input('limit', sql.Int, input.limit + 1)
      .input('from', sql.Date, input.from ? new Date(`${input.from}T00:00:00Z`) : null).input('to', sql.Date, input.to ? new Date(`${input.to}T00:00:00Z`) : null)
      .input('afterTime', sql.NVarChar(64), input.after?.createdAt ?? null).input('afterId', sql.NVarChar(256), input.after?.id ?? null);
    const rows = (await this.read(request, `SELECT TOP (@limit) ${select} FROM daily.nutrition_meals WHERE owner_object_id=@owner
      AND (@from IS NULL OR meal_date>=@from) AND (@to IS NULL OR meal_date<=@to)
      AND (@afterTime IS NULL OR created_at>@afterTime OR (created_at=@afterTime AND id>@afterId)) ORDER BY created_at,id;`, signal)).recordset;
    const more = rows.length > input.limit; if (more) rows.pop();
    const last = rows.at(-1);
    return { rows, next: more && last ? { createdAt: last.created_at as string, id: last.id as string } : null };
  }
  async days(input: { from: string; to: string; limit: number; after?: { date: string } }, signal: AbortSignal): Promise<DaysPage> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 400 ||
        Object.keys(input).some(key => !['from', 'to', 'limit', 'after'].includes(key))) throw new TypeError('Invalid nutrition day page');
    date(input.from); date(input.to);
    if (input.from > input.to || Date.parse(input.to) - Date.parse(input.from) > 366 * 86_400_000) throw new TypeError('Invalid nutrition day range');
    if (input.after) {
      date(input.after.date);
      if (input.after.date < input.from || input.after.date > input.to) throw new TypeError('Invalid nutrition day cursor');
    }
    const rows = (await this.read(this.request(this.pool, signal)
      .input('from', sql.Date, new Date(`${input.from}T00:00:00Z`))
      .input('to', sql.Date, new Date(`${input.to}T00:00:00Z`))
      .input('limit', sql.Int, input.limit)
      .input('afterDate', sql.Date, input.after ? new Date(`${input.after.date}T00:00:00Z`) : null),
    `SELECT TOP (@limit + 1) meal_date,COUNT(*) AS meal_count,
        SUM(energy_kcal) AS energy_kcal,SUM(protein_grams) AS protein_grams,
        SUM(carbohydrates_grams) AS carbohydrates_grams,SUM(fat_grams) AS fat_grams,
        SUM(fiber_grams) AS fiber_grams,
        COUNT(energy_kcal) AS energy_count,COUNT(protein_grams) AS protein_count,
        COUNT(carbohydrates_grams) AS carbohydrates_count,COUNT(fat_grams) AS fat_count,
        COUNT(fiber_grams) AS fiber_count,MAX(updated_at) AS latest_updated_at
      FROM daily.nutrition_meals WHERE owner_object_id=@owner AND deleted_at IS NULL
        AND meal_date BETWEEN @from AND @to AND (@afterDate IS NULL OR meal_date>@afterDate)
      GROUP BY meal_date ORDER BY meal_date;`, signal)).recordset;
    const more = rows.length > input.limit;
    const page = rows.slice(0, input.limit).map(row => {
      const nutrientCounts = [
        ['energy_kcal', 'energy_count'], ['protein_grams', 'protein_count'],
        ['carbohydrates_grams', 'carbohydrates_count'], ['fat_grams', 'fat_count'],
        ['fiber_grams', 'fiber_count'],
      ] as const;
      const unknown = nutrientCounts.filter(([, count]) => row[count] === 0).map(([nutrient]) => nutrient);
      const partial = nutrientCounts.filter(([, count]) => Number(row[count]) > 0 && Number(row[count]) < Number(row.meal_count))
        .map(([nutrient]) => nutrient);
      return {
        meal_date: row.meal_date, meal_count: row.meal_count, energy_kcal: row.energy_kcal,
        protein_grams: row.protein_grams, carbohydrates_grams: row.carbohydrates_grams,
        fat_grams: row.fat_grams, fiber_grams: row.fiber_grams,
        unknown_nutrients: unknown, partial_nutrients: partial, latest_updated_at: row.latest_updated_at,
      };
    });
    const last = page.at(-1);
    const key = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
    return { rows: page, next: more && last ? { date: key(last.meal_date) } : null };
  }
  async feedback(mealKey: string, preference: 'like' | 'dislike' | null, signal: AbortSignal,
    expectedRevision?: bigint, reviewedFavorite?: string): Promise<Record<string, unknown>> {
    text(mealKey); if (preference !== null && preference !== 'like' && preference !== 'dislike') throw new TypeError('Invalid meal preference');
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'bigint' || expectedRevision < 0n || expectedRevision >= 9223372036854775807n)) throw new TypeError('Invalid feedback revision');
    return this.transaction(signal, async (transaction, changed) => {
      if (reviewedFavorite !== undefined) {
        const favorite = (await this.query(this.request(transaction, signal).input('id', sql.NVarChar(256), mealKey),
          `SELECT * FROM daily.nutrition_favorites WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`, signal)).recordset[0];
        if (!favorite || favoriteFingerprint(favorite) !== reviewedFavorite) throw new ToolRefusal('The reviewed favourite changed. Review it again.');
      }
      const current = (await this.query(this.request(transaction, signal).input('key', sql.NVarChar(256), mealKey),
        'SELECT * FROM daily.nutrition_recommendation_feedback WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND meal_key=@key;', signal)).recordset[0];
      if (current && current.meal_key !== mealKey) throw new ToolRefusal('This nutrition key conflicts with an existing exact key.');
      const currentRevision = current ? BigInt(current.revision as string) : 0n;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        if (currentRevision === expectedRevision + 1n && current?.preference === preference) return current;
        throw new ToolRefusal('Food preference changed. Read the latest revision before updating it.');
      }
      if (current && current.preference === preference) return current;
      const now = this.now(); instant(now);
      const request = this.request(transaction, signal).input('key', sql.NVarChar(256), mealKey).input('preference', sql.NVarChar(256), preference).input('now', sql.NVarChar(64), now);
      const saved = (await this.query(request, current
        ? `UPDATE daily.nutrition_recommendation_feedback SET preference=@preference,revision=revision+1,updated_at=@now OUTPUT INSERTED.* WHERE owner_object_id=@owner AND ${equalKey('meal_key', 'key')};`
        : `INSERT daily.nutrition_recommendation_feedback(owner_object_id,meal_key,preference,created_at,updated_at) OUTPUT INSERTED.* VALUES(@owner,@key,@preference,@now,@now);`, signal)).recordset[0]!;
      changed();
      return saved;
    }, healthQuerySources.favorites);
  }
  async preferences(keys: readonly string[], signal: AbortSignal): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 50) throw new TypeError('Invalid feedback keys');
    keys.forEach(key => text(key));
    const request = this.request(this.pool, signal);
    const unique = [...new Set(keys)];
    unique.forEach((key, index) => request.input(`key${index}`, sql.NVarChar(256), key));
    return (await this.read(request, `SELECT meal_key,preference,revision,created_at,updated_at FROM daily.nutrition_recommendation_feedback WHERE owner_object_id=@owner AND
      (${unique.map((_, index) => `(${equalKey('meal_key', `key${index}`)})`).join(' OR ')});`, signal)).recordset;
  }
  async disliked(keys: readonly string[], signal: AbortSignal): Promise<Set<string>> {
    if (!Array.isArray(keys) || keys.length > 1000) throw new TypeError('Invalid suggestion keys');
    keys.forEach((key) => text(key)); signal.throwIfAborted();
    if (!keys.length) return new Set();
    const request = this.request(this.pool, signal);
    keys.forEach((key, index) => request.input(`key${index}`, sql.NVarChar(256), key));
    const rows = (await this.read(request, `SELECT meal_key FROM daily.nutrition_recommendation_feedback WHERE owner_object_id=@owner AND preference=N'dislike'
      AND (${keys.map((_, index) => `(${equalKey('meal_key', `key${index}`)})`).join(' OR ')});`, signal)).recordset;
    return new Set(rows.map((row) => row.meal_key as string));
  }
  async suggestions(candidates: readonly Suggestion[], context: BudgetContext, signal: AbortSignal): Promise<Suggestion[]> {
    // Validate context/candidate bounds before SQL, then always consult persisted owner feedback.
    suggest(candidates, new Set(), context);
    candidates = structuredClone(candidates); context = structuredClone(context);
    return suggest(candidates, await this.disliked(candidates.map((candidate) => candidate.mealKey), signal), context);
  }

  /** Exactly one retained source operation key or explicitly accepted definition. */
  async favorite(input: FavoriteInput, authority: FavoriteAuthority, signal: AbortSignal): Promise<Record<string, unknown>> {
    text(input.id); text(input.name);
    if (Object.keys(input).some((key) => !['id', 'sourceIdempotencyKey', 'definition', 'name', 'aliases'].includes(key)) || !Array.isArray(input.aliases) || input.aliases.length > 30 ||
        Number(input.sourceIdempotencyKey !== undefined) + Number(input.definition !== undefined) !== 1) throw new TypeError('Choose exactly one favourite source');
    if (authority.explicit !== true) throw new ToolRefusal('Explicit intent to save this favourite is required.');
    for (const value of [authority.expectedRevision, authority.sourceRevision]) {
      if (value !== undefined && (typeof value !== 'bigint' || value < 0n || value >= 9223372036854775807n)) throw new TypeError('Invalid favourite revision');
    }
    if (input.sourceIdempotencyKey !== undefined) text(input.sourceIdempotencyKey);
    if (input.definition) {
      const definition = input.definition;
      if (Object.keys(definition).some((key) => !['mealName','mealType','components','confidence','provenance','energyKcal','proteinGrams','carbohydratesGrams','fatGrams','fiberGrams'].includes(key))) throw new TypeError('Invalid favourite definition');
      writeDefinition(definition);
      if (definition.confidence !== 'accurate' && authority.estimateAccepted !== true) throw new ToolRefusal('Accept the displayed estimated favourite definition first.');
    }
    input = structuredClone(input);
    const normalized = normalizeSearchText(input.name);
    const aliases = [...new Set(input.aliases.map((alias) => { normalizeSearchText(alias); return alias; }))];
    return this.transaction(signal, async (transaction, changed) => {
      const source = input.sourceIdempotencyKey === undefined ? null : (await this.query(this.request(transaction, signal).input('key', sql.NVarChar(256), input.sourceIdempotencyKey),
        `SELECT ${select} FROM daily.nutrition_meals WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND deleted_at IS NULL AND ${equalKey('idempotency_key', 'key')};`, signal)).recordset[0];
      if (input.sourceIdempotencyKey !== undefined && !source) throw new ToolRefusal('The source intake is unavailable.');
      if (authority.sourceRevision !== undefined && (!source || BigInt(source.revision as string) !== authority.sourceRevision)) throw new ToolRefusal('The reviewed source intake changed. Review it again.');
      const namespace = await this.favoriteNamespace(transaction, signal);
      const matches = namespace.filter((row) => row.id === input.id || favoriteNames(row).slice(0, 2).includes(normalized));
      if (matches.length > 1) throw new ToolRefusal('The favourite name is ambiguous.');
      const existing = matches[0];
      const favoriteId = existing?.id as string | undefined ?? input.id;
      // One owner-local name/alias namespace; do not silently redirect a favourite.
      const proposedNames = new Set([normalized, ...aliases.map(normalizeSearchText)]);
      const conflicts = namespace.filter((row) => row.id !== favoriteId && favoriteNames(row).some((name) => proposedNames.has(name)));
      if (conflicts.length) throw new ToolRefusal('This favourite name or alias is already used.');
      const now = this.now(); instant(now);
      const request = this.request(transaction, signal).input('id', sql.NVarChar(256), favoriteId).input('name', sql.NVarChar(sql.MAX), input.name)
        .input('normalized', sql.NVarChar(256), normalized).input('aliases', sql.NVarChar(sql.MAX), JSON.stringify(aliases)).input('now', sql.NVarChar(64), now);
      const definition = input.definition;
      const valuesFromDefinition: Record<string, unknown> = definition ? { meal_name: definition.mealName, meal_type: definition.mealType, components_json: canonicalJson(definition.components),
        energy_kcal: definition.energyKcal, protein_grams: definition.proteinGrams, carbohydrates_grams: definition.carbohydratesGrams, fat_grams: definition.fatGrams,
        fiber_grams: definition.fiberGrams, confidence: definition.confidence, nutrient_provenance_json: canonicalJson(definition.provenance) } : {};
      const desired = { favorite_name: input.name, normalized_name: normalized, aliases_json: JSON.stringify(aliases),
        source_meal_id: source?.id ?? null, source_idempotency_key: source?.idempotency_key ?? null,
        ...Object.fromEntries(['meal_name', 'meal_type', 'components_json', 'energy_kcal', 'protein_grams', 'carbohydrates_grams', 'fat_grams', 'fiber_grams', 'confidence', 'nutrient_provenance_json']
          .map(column => [column, source ? source[column] : valuesFromDefinition[column]])) };
      const unchanged = existing && Object.entries(desired).every(([column, value]) => existing[column] === value);
      if (authority.expectedRevision !== undefined) {
        const currentRevision = existing ? BigInt(existing.revision as string) : 0n;
        if (currentRevision !== authority.expectedRevision) {
          if (existing && unchanged && currentRevision === authority.expectedRevision + 1n) return existing;
          throw new ToolRefusal('Favourite changed. Read the latest revision before saving it.');
        }
      }
      if (existing && unchanged) return existing;
      for (const column of ['meal_name', 'meal_type', 'components_json', 'energy_kcal', 'protein_grams', 'carbohydrates_grams', 'fat_grams', 'fiber_grams', 'confidence', 'nutrient_provenance_json'] as const) {
        const type = ['energy_kcal', 'protein_grams', 'carbohydrates_grams', 'fat_grams', 'fiber_grams'].includes(column) ? sql.Float : sql.NVarChar(sql.MAX);
        request.input(column, type, source ? source[column] : valuesFromDefinition[column]);
      }
      request.input('mealId', sql.NVarChar(256), source?.id ?? null).input('sourceKey', sql.NVarChar(256), source?.idempotency_key ?? null);
      const values = ['meal_name', 'meal_type', 'components_json', 'energy_kcal', 'protein_grams', 'carbohydrates_grams', 'fat_grams', 'fiber_grams', 'confidence', 'nutrient_provenance_json'];
      const saved = (await this.query(request, `IF EXISTS(SELECT 1 FROM daily.nutrition_favorites WHERE owner_object_id=@owner AND id=@id AND DATALENGTH(id)<>DATALENGTH(@id)) THROW 51001,'Nutrition key conflict',1;
        IF EXISTS(SELECT 1 FROM daily.nutrition_favorites WHERE owner_object_id=@owner AND id=@id)
        UPDATE daily.nutrition_favorites SET favorite_name=@name,normalized_name=@normalized,aliases_json=@aliases,${values.map((c) => `[${c}]=@${c}`).join(',')},source_meal_id=@mealId,source_idempotency_key=@sourceKey,revision=revision+1,updated_at=@now OUTPUT INSERTED.* WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};
        ELSE INSERT daily.nutrition_favorites(owner_object_id,id,favorite_name,normalized_name,aliases_json,${values.join(',')},source_meal_id,source_idempotency_key,created_at,updated_at)
        OUTPUT INSERTED.* VALUES(@owner,@id,@name,@normalized,@aliases,${values.map((c) => `@${c}`).join(',')},@mealId,@sourceKey,@now,@now);`, signal)).recordset[0]!;
      changed();
      return saved;
    }, healthQuerySources.favorites);
  }
  async findFavorite(name: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const normalized = normalizeSearchText(name);
    const matches = (await this.favoriteNamespace(this.pool, signal)).filter((row) => favoriteNames(row).includes(normalized));
    if (matches.length > 1) throw new ToolRefusal('The favourite alias is ambiguous.');
    return matches[0] ?? null;
  }
  private async favoriteNamespace(parent: sql.Transaction | sql.ConnectionPool, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    // Lock the owner namespace through updates: JS normalization matches the source exactly,
    // including raw imported aliases, without a lossy SQL collation or importer rewrite.
    const request = this.request(parent, signal);
    const query = `SELECT TOP (1001) * FROM daily.nutrition_favorites ${parent instanceof sql.Transaction ? 'WITH (UPDLOCK,HOLDLOCK)' : ''} WHERE owner_object_id=@owner ORDER BY id;`;
    const rows = (await (parent instanceof sql.Transaction ? this.query(request, query, signal) : this.read(request, query, signal))).recordset;
    if (rows.length > 1000) throw new ToolRefusal('Favourite namespace exceeds safe lookup limits.');
    return rows;
  }
  /** Exact owner-owned favourites/aliases outrank historical meal-name matches. */
  async lookupSaved(name: string, signal: AbortSignal): Promise<{ source: 'favorite' | 'history'; row: Record<string, unknown> } | null> {
    const favorite = favoriteSearchKey(name) === null ? null : await this.findFavorite(name, signal);
    if (favorite) return { source: 'favorite', row: favorite };
    const row = (await this.read(this.request(this.pool, signal).input('name', sql.NVarChar(sql.MAX), name),
      `SELECT TOP (1) ${select} FROM daily.nutrition_meals WHERE owner_object_id=@owner AND deleted_at IS NULL
        AND meal_name COLLATE Latin1_General_100_BIN2=@name AND DATALENGTH(meal_name)=DATALENGTH(@name) ORDER BY created_at DESC,id DESC;`, signal)).recordset[0];
    return row ? { source: 'history', row } : null;
  }
  async favorites(input: { limit: number; afterId?: string }, signal: AbortSignal): Promise<{ rows: Record<string, unknown>[]; nextId: string | null }> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100 || Object.keys(input).some((key) => !['limit', 'afterId'].includes(key))) throw new TypeError('Invalid favourite page');
    if (input.afterId !== undefined) text(input.afterId);
    const request = this.request(this.pool, signal).input('limit', sql.Int, input.limit + 1).input('after', sql.NVarChar(256), input.afterId ?? null);
    const rows = (await this.read(request, 'SELECT TOP (@limit) * FROM daily.nutrition_favorites WHERE owner_object_id=@owner AND (@after IS NULL OR id>@after) ORDER BY id;', signal)).recordset;
    const more = rows.length > input.limit; if (more) rows.pop();
    return { rows, nextId: more ? rows.at(-1)!.id as string : null };
  }
  async favoriteRecords(ids: readonly string[], signal: AbortSignal): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50) throw new TypeError('Invalid favourite keys');
    ids.forEach(id => text(id));
    const unique = [...new Set(ids)]; const request = this.request(this.pool, signal);
    unique.forEach((id, index) => request.input(`id${index}`, sql.NVarChar(256), id));
    const rows = (await this.read(request, `SELECT * FROM daily.nutrition_favorites WHERE owner_object_id=@owner AND
      (${unique.map((_, index) => `(${equalKey('id', `id${index}`)})`).join(' OR ')});`, signal)).recordset;
    return unique.map(id => {
      const row = rows.find(row => row.id === id);
      if (!row) throw new ToolRefusal('Every saved-food reference must be an owned favourite.');
      return row;
    });
  }
  /** Plans never call log, nutrition_queue or Apple Health export. */
  async savePlan(input: PlanRequest, expectedRevision: bigint, signal: AbortSignal,
    reviewedFavorites?: ReadonlyMap<string, string>): Promise<Record<string, unknown>> {
    if (!input || Object.keys(input).some((key) => !['id','name','description','entries'].includes(key)) || !Array.isArray(input.entries) || input.entries.length < 3 || input.entries.length > 50) throw new TypeError('Invalid plan definition');
    text(input.id); text(input.name); if (input.description !== null) text(input.description, 4000);
    for (const entry of input.entries) { if (Object.keys(entry).some((key) => !['slot','favoriteId'].includes(key)) || !['breakfast','lunch','dinner','snack'].includes(entry.slot)) throw new TypeError('Invalid plan slot'); text(entry.favoriteId); }
    for (const slot of ['breakfast','lunch','dinner']) if (input.entries.filter((entry) => entry.slot === slot).length !== 1) throw new TypeError('Plan requires one breakfast, lunch and dinner');
    input = structuredClone(input); if (typeof expectedRevision !== 'bigint' || expectedRevision < 0n || expectedRevision >= 9223372036854775807n) throw new TypeError('Invalid plan revision');
    const sourceReviews = reviewedFavorites ? new Map(reviewedFavorites) : undefined;
    if (sourceReviews) {
      if (sourceReviews.size !== new Set(input.entries.map(entry => entry.favoriteId)).size ||
          input.entries.some(entry => !/^[a-f0-9]{64}$/u.test(sourceReviews.get(entry.favoriteId) ?? ''))) throw new TypeError('Invalid reviewed plan sources');
    }
    const normalized = normalizeSearchText(input.name);
    return this.transaction(signal, async (transaction, changed) => {
      const rows = (await this.query(this.request(transaction, signal), `SELECT TOP (1001) * FROM daily.nutrition_meal_plans WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner ORDER BY id;`, signal)).recordset;
      if (rows.length > 1000) throw new ToolRefusal('Plan namespace exceeds safe lookup limits.');
      const existing = rows.filter((row) => row.id === input.id || normalizeSearchText(row.normalized_name as string) === normalized || normalizeSearchText(row.plan_name as string) === normalized);
      if (existing.length > 1) throw new ToolRefusal('Plan name conflicts with another existing plan.');
      const row = existing[0];
      const snapshots = new Map<string, Record<string, unknown>>();
      for (const favoriteId of [...new Set(input.entries.map((entry) => entry.favoriteId))].sort()) {
        const favorite = (await this.query(this.request(transaction, signal).input('id', sql.NVarChar(256), favoriteId),
          `SELECT * FROM daily.nutrition_favorites WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('id','id')};`, signal)).recordset[0];
        if (!favorite) throw new ToolRefusal('Every plan slot must reference an owned favourite.'); snapshots.set(favoriteId, favorite);
        if (sourceReviews && favoriteFingerprint(favorite) !== sourceReviews.get(favoriteId)) throw new ToolRefusal('A reviewed plan favourite changed. Review the plan again.');
      }
      const { items, ...totals } = preparePlan(input, [...snapshots.values()]);
      const columns = { plan_name: input.name, normalized_name: normalized, description: input.description, items_json: canonicalJson(items),
        energy_kcal: totals.energyKcal, protein_grams: totals.proteinGrams, carbohydrates_grams: totals.carbohydratesGrams, fat_grams: totals.fatGrams, fiber_grams: totals.fiberGrams };
      if (row) {
        if (row.deleted_at !== null) throw new ToolRefusal('Plan unavailable or key conflict.');
        if (BigInt(row.revision as string) === expectedRevision + 1n && Object.entries(columns).every(([key, value]) => row[key] === value)) return row;
        if (BigInt(row.revision as string) !== expectedRevision) throw new ToolRefusal('Plan changed. Read the latest revision first.');
      } else if (expectedRevision !== 0n) throw new ToolRefusal('Plan not found.');
      const now = this.now(); instant(now);
      const request = this.request(transaction, signal).input('id', sql.NVarChar(256), row?.id ?? input.id).input('now', sql.NVarChar(64), now);
      for (const [column, value] of Object.entries(columns)) request.input(column, column.endsWith('_kcal') || column.endsWith('_grams') ? sql.Float : sql.NVarChar(sql.MAX), value);
      const query = row ? `UPDATE daily.nutrition_meal_plans SET ${Object.keys(columns).map((c) => `[${c}]=@${c}`).join(',')},revision=revision+1,updated_at=@now OUTPUT INSERTED.* WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`
        : `INSERT daily.nutrition_meal_plans(owner_object_id,id,${Object.keys(columns).join(',')},created_at,updated_at) OUTPUT INSERTED.* VALUES(@owner,@id,${Object.keys(columns).map((c) => `@${c}`).join(',')},@now,@now);`;
      const saved = (await this.query(request, query, signal)).recordset[0]!;
      changed();
      return saved;
    }, healthQuerySources.plans);
  }
  async plans(input: { limit: number; afterId?: string }, signal: AbortSignal): Promise<{ rows: Record<string, unknown>[]; nextId: string | null }> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100 || Object.keys(input).some((key) => !['limit', 'afterId'].includes(key))) throw new TypeError('Invalid plan page');
    if (input.afterId !== undefined) text(input.afterId);
    const request = this.request(this.pool, signal).input('limit', sql.Int, input.limit + 1).input('after', sql.NVarChar(256), input.afterId ?? null);
    const rows = (await this.read(request, 'SELECT TOP (@limit) * FROM daily.nutrition_meal_plans WHERE owner_object_id=@owner AND (@after IS NULL OR id>@after) ORDER BY id;', signal)).recordset;
    const more = rows.length > input.limit; if (more) rows.pop();
    return { rows, nextId: more ? rows.at(-1)!.id as string : null };
  }
  async planRecord(id: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    text(id);
    return (await this.read(this.request(this.pool, signal).input('id', sql.NVarChar(256), id),
      `SELECT * FROM daily.nutrition_meal_plans WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`, signal)).recordset[0] ?? null;
  }
  async findPlan(name: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const normalized = normalizeSearchText(name);
    const rows = (await this.read(this.request(this.pool, signal),
      'SELECT TOP (1001) * FROM daily.nutrition_meal_plans WHERE owner_object_id=@owner ORDER BY id;', signal)).recordset;
    if (rows.length > 1000) throw new ToolRefusal('Plan namespace exceeds safe lookup limits.');
    const matches = rows.filter(row => normalizeSearchText(row.normalized_name as string) === normalized || normalizeSearchText(row.plan_name as string) === normalized);
    if (matches.length > 1) throw new ToolRefusal('Plan name conflicts with another existing plan.');
    return matches[0] ?? null;
  }
  async removePlan(id: string, expectedRevision: bigint, signal: AbortSignal): Promise<Record<string, unknown>> {
    text(id); if (typeof expectedRevision !== 'bigint' || expectedRevision < 1n || expectedRevision >= 9223372036854775807n) throw new TypeError('Invalid plan revision');
    return this.transaction(signal, async (transaction, changed) => {
      const row = (await this.query(this.request(transaction, signal).input('id', sql.NVarChar(256), id),
        `SELECT * FROM daily.nutrition_meal_plans WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`, signal)).recordset[0];
      if (!row) throw new ToolRefusal('Plan not found.');
      if (row.deleted_at !== null && BigInt(row.revision as string) === expectedRevision + 1n) return row;
      if (row.deleted_at !== null || BigInt(row.revision as string) !== expectedRevision) throw new ToolRefusal('Plan changed. Read the latest revision first.');
      const now = this.now(); instant(now);
      const saved = (await this.query(this.request(transaction, signal).input('id', sql.NVarChar(256), id).input('now', sql.NVarChar(64), now),
        `UPDATE daily.nutrition_meal_plans SET deleted_at=@now,updated_at=@now,revision=revision+1 OUTPUT INSERTED.* WHERE owner_object_id=@owner AND ${equalKey('id', 'id')};`, signal)).recordset[0]!;
      changed();
      return saved;
    }, healthQuerySources.plans);
  }
}
