import { DefaultAzureCredential } from '@azure/identity';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../config.js';
import { createArmModelCatalogueReader, fallbackModelCatalogue } from '../../core/model-catalog.js';
import { loadDatabaseConfig } from '../../database/config.js';
import { createDatabase } from '../../database/lifecycle.js';
import { createPiStore } from '../../database/pi-store.js';
import { createProactiveEventStore, readRecordedEvents } from '../../database/proactive-event-store.js';
import { createProactiveStore } from '../../database/proactive-store.js';
import { canRunWithinBudget, effectiveProactiveBudget } from '../../proactive/budget.js';
import { createFoundryPriorityScorer, scorerWorstCaseDkk } from '../../proactive/events/priority/model-scorer.js';
import { MAX_SCORED_PER_SCREEN, SCORE_BATCH_SIZE, SCREEN_WINDOW } from '../../proactive/events/priority/service.js';
import { monthKey } from '../../proactive/time.js';
import { createPiBackgroundSlotService } from '../activation-slots.js';
import { formatRehearsal, rehearse } from './rehearsal.js';

const usage = `Usage: node dist/pi/brain/rehearsal-cli.js (--since <ISO> [--until <ISO>] | --ids <uuid,...>)
  [--limit <n>] [--at <ISO>] [--free-turn] [--show-wake]
Replays recorded PI events through screening, the plan, the claim and the gates of a wake, without sending anything.
  --limit      events to load, oldest first (default 50, at most ${SCREEN_WINDOW})
  --at         the time the rehearsal runs at (default: one second after the last loaded event arrived)
  --free-turn  pretend a turn is free now (no spacing, daily cap or pacing)
  --show-wake  print the message the wake would have been given`;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function instant(value: string | undefined, name: string): Date | undefined {
  if (value === undefined) return undefined;
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) throw new RangeError(`--${name} is not a valid time.`);
  return at;
}

export function rehearsalArguments(args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args], strict: true, allowPositionals: false,
    options: {
      since: { type: 'string' }, until: { type: 'string' }, ids: { type: 'string' }, limit: { type: 'string' },
      at: { type: 'string' }, 'free-turn': { type: 'boolean' }, 'show-wake': { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) return undefined;
  const ids = values.ids?.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
  if ((ids === undefined) === (values.since === undefined) || (ids && values.until !== undefined)) {
    throw new RangeError('Give either --since (with an optional --until) or --ids.');
  }
  if (ids && (ids.length === 0 || !ids.every((id) => uuid.test(id)))) throw new RangeError('--ids takes event ids separated by commas.');
  const limit = values.limit === undefined ? 50 : Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > SCREEN_WINDOW) throw new RangeError(`--limit is a whole number from 1 to ${SCREEN_WINDOW}.`);
  const since = instant(values.since, 'since');
  const until = instant(values.until, 'until');
  return {
    ...(ids ? { ids } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}), limit,
    at: instant(values.at, 'at'), freeTurn: values['free-turn'] === true, showWake: values['show-wake'] === true,
  };
}

async function main(args: readonly string[]): Promise<void> {
  const parsed = rehearsalArguments(args);
  if (!parsed) { process.stdout.write(`${usage}\n`); return; }
  const config = loadConfig();
  const sqlConfig = loadDatabaseConfig();
  if (!sqlConfig) throw new Error('The SQL configuration is required.');
  const owner = config.auth.ownerObjectId;
  const managedIdentityClientId = process.env.SQL_MANAGED_IDENTITY_CLIENT_ID;
  const credential = new DefaultAzureCredential(managedIdentityClientId ? { managedIdentityClientId } : {});
  const token = async (scope: string, signal?: AbortSignal) => {
    const result = await credential.getToken(scope, signal ? { abortSignal: signal } : {});
    if (!result) throw new Error('Token unavailable');
    return result.token;
  };
  const database = createDatabase(sqlConfig);
  try {
    await database.initialize();
    const proactive = createProactiveStore(database.pool, owner);
    const recorded = await readRecordedEvents(database.pool, owner, parsed);
    if (recorded.length === 0) { process.stdout.write('No recorded events match. Nothing was rehearsed.\n'); return; }
    const at = parsed.at ?? new Date(Math.max(...recorded.map(({ event }) => event.receivedAt.getTime())) + 1_000);

    // Refuse before any model call when the worst case of the scoring would pass the monthly cap.
    const [settings, policy] = await Promise.all([proactive.settings.read(), proactive.priorities.current()]);
    const batches = Math.ceil(Math.min(recorded.length, MAX_SCORED_PER_SCREEN) / SCORE_BATCH_SIZE);
    const worstCaseDkk = batches * scorerWorstCaseDkk(SCORE_BATCH_SIZE, policy.text);
    const limitDkk = effectiveProactiveBudget(settings.monthlyBudgetDkk);
    const spentDkk = await proactive.spend.monthTotal(monthKey(new Date()));
    if (limitDkk <= 0 || !canRunWithinBudget(limitDkk, spentDkk, worstCaseDkk)) {
      process.stdout.write(`Refused: ${spentDkk.toFixed(2)} of ${limitDkk.toFixed(2)} DKK is spent this month and the rehearsal could cost up to ${worstCaseDkk.toFixed(4)} DKK.\n`);
      process.exitCode = 2;
      return;
    }

    const liveQueue = createProactiveEventStore(database.pool, owner);
    const slots = createPiBackgroundSlotService({ queue: liveQueue, proactive, now: () => at });
    const scorer = createFoundryPriorityScorer({
      modelCatalogue: config.foundryAccountResourceId
        ? createArmModelCatalogueReader({ resourceId: config.foundryAccountResourceId, getToken: token })
        : { read: async () => fallbackModelCatalogue() },
      getCredentialToken: token,
      foundryProjectEndpoint: config.foundryProjectEndpoint,
    });
    const report = await rehearse({
      recorded, at, owner, timeZone: config.googleTimeZone ?? 'Europe/Copenhagen',
      proactive, piStore: createPiStore(database.pool), slotStatus: () => slots.status(),
      outcomeStats: (since) => liveQueue.outcomeStats(since), scorer, freeTurn: parsed.freeTurn,
    });
    process.stdout.write(formatRehearsal(report, { showWake: parsed.showWake }));
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // Only the error class and a message the command wrote itself; never data.
    process.stderr.write(error instanceof RangeError ? `${error.message}\n${usage}\n` : `PI rehearsal failed (${error instanceof Error ? error.name : 'unknown'}).\n`);
    process.exitCode = 1;
  });
}
